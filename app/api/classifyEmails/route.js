import { NextResponse } from "next/server.js";
import { init, getCached, setCached } from "./cache.js";

export async function POST(req) {
    try {
        const { emails } = await req.json();

        const geminiApiKey = process.env.GEMINI_API_KEY;
        const openaiApiKey = process.env.OPENAI_API_KEY;

        if (!geminiApiKey && !openaiApiKey) {
            return NextResponse.json({ error: "Missing Gemini and OpenAI API keys in environment" }, { status: 500 });
        }

        // Helper: wait
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));

        async function generateWithGemini(prompt) {
            let attempts = 0;
            let lastError = "";
            while (attempts < 4) {
                attempts += 1;
                try {
                    const res = await fetch(
                        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent",
                        {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "x-goog-api-key": geminiApiKey,
                            },
                            body: JSON.stringify({
                                contents: [{ parts: [{ text: prompt }] }],
                                generationConfig: {
                                    temperature: 0.0,
                                    maxOutputTokens: 800,
                                },
                            }),
                        }
                    );

                    if (!res.ok) {
                        const body = await res.text();
                        const error = `Gemini API error (status=${res.status}): ${body}`;
                        console.error(error);
                        lastError = error;
                        if (res.status === 429) {
                            const backoff = 1000 * Math.pow(2, attempts - 1);
                            await wait(backoff);
                            continue;
                        }
                        throw new Error(error);
                    }

                    const data = await res.json();
                    return data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
                } catch (err) {
                    lastError = err?.message || String(err);
                    console.error("Gemini batch classification error:", err);
                    const backoff = 1000 * Math.pow(2, attempts - 1);
                    await wait(backoff);
                }
            }
            throw new Error(`Gemini classification failed after ${attempts} attempts. Last error: ${lastError || "no response"}`);
        }

        async function generateWithOpenAI(prompt) {
            const res = await fetch("https://api.openai.com/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${openaiApiKey}`,
                },
                body: JSON.stringify({
                    model: "gpt-3.5-turbo",
                    messages: [
                        { role: "system", content: "You are an assistant that classifies emails into one of the allowed categories." },
                        { role: "user", content: prompt },
                    ],
                    temperature: 0.0,
                    max_tokens: 800,
                }),
            });

            if (!res.ok) {
                const body = await res.text();
                const error = `OpenAI API error (status=${res.status}): ${body}`;
                console.error(error);
                throw new Error(error);
            }

            const data = await res.json();
            return data?.choices?.[0]?.message?.content || "";
        }

        // Initialize cache (best-effort)
        await init();

        // Categories the classifier should return
        const allowedCategories = [
            "Important",
            "Promotions",
            "Social",
            "Marketing",
            "Spam",
            "General",
            "Updates",
            "Finance",
            "Travel",
            "Personal",
            "Work",
        ];

        // Simple synonyms map to normalize possible responses
        const synonyms = {
            promo: "Promotions",
            promotion: "Promotions",
            newsletter: "Marketing",
            invoice: "Finance",
            billing: "Finance",
            trip: "Travel",
            booking: "Travel",
            boss: "Work",
            meeting: "Work",
            friend: "Social",
            social: "Social",
            update: "Updates",
            updates: "Updates",
            personal: "Personal",
            important: "Important",
            spam: "Spam",
            general: "General",
        };

        // Batch-classify: group uncached emails into batches to reduce API calls
        const classifiedEmails = [];
        const warnings = [];
        const providersUsed = new Set();

        // First, add cached values and collect uncached items
        const uncached = [];
        for (const email of emails) {
            const cached = getCached(email.id);
            if (cached) {
                classifiedEmails.push({ ...email, category: cached });
            } else {
                uncached.push(email);
            }
        }

        const BATCH_SIZE = 2; // number of emails per Gemini call
        for (let i = 0; i < uncached.length; i += BATCH_SIZE) {
            const batch = uncached.slice(i, i + BATCH_SIZE);

            // Construct prompt listing emails and asking for JSON output
            const itemsText = batch
                .map((e, idx) => `ID:${e.id}\nSubject: ${e.subject || ""}\nFrom: ${e.from || ""}\nSnippet: ${e.snippet || ""}`)
                .join("\n---\n");

            const prompt = `You are an assistant that classifies emails into one of these categories: ${allowedCategories.join(", ")}.\n\n` +
                `For the following emails, return ONLY a JSON array of objects with keys \"id\" and \"category\". Category must be one of the allowed categories and be a single word. Example output: [{"id":"MSG_1","category":"Promotions"}, ...]\n\n` +
                `Emails:\n${itemsText}\n\nRespond with JSON only.`;

            let respText = null;
            let lastError = "";

            async function runBatch() {
                if (geminiApiKey) {
                    try {
                        providersUsed.add("Gemini");
                        return await generateWithGemini(prompt);
                    } catch (err) {
                        lastError = err?.message || String(err);
                        warnings.push(`Gemini failed for batch starting at index ${i}: ${lastError}`);
                        console.error("Gemini batch failed, falling back to OpenAI if available:", err);
                    }
                }

                if (openaiApiKey) {
                    try {
                        providersUsed.add("OpenAI");
                        return await generateWithOpenAI(prompt);
                    } catch (err) {
                        lastError = err?.message || String(err);
                        warnings.push(`OpenAI failed for batch starting at index ${i}: ${lastError}`);
                        console.error("OpenAI batch classification error:", err);
                    }
                }

                throw new Error(`Classification failed after trying available providers. Last error: ${lastError || "no response"}`);
            }

            respText = await runBatch();

            // Try to extract JSON from the response
            let parsed = null;
            if (respText) {
                const start = respText.indexOf("[");
                const end = respText.lastIndexOf("]");
                if (start !== -1 && end !== -1 && end > start) {
                    const jsonStr = respText.slice(start, end + 1);
                    try {
                        parsed = JSON.parse(jsonStr);
                    } catch (e) {
                        console.error("Failed to parse JSON from Gemini response:", e, jsonStr);
                    }
                }
            }

            if (Array.isArray(parsed)) {
                // Apply returned categories and cache them
                for (const obj of parsed) {
                    const id = obj.id;
                    const categoryRaw = obj.category || obj.label || obj.type || "General";
                    const normalizedKey = String(categoryRaw).trim().toLowerCase().replace(/[^a-z]/g, "");
                    let category = synonyms[normalizedKey] || normalizedKey;
                    category = category.charAt(0).toUpperCase() + category.slice(1).toLowerCase();
                    if (!allowedCategories.includes(category)) category = "General";

                    const email = batch.find((e) => e.id === id);
                    if (email) {
                        classifiedEmails.push({ ...email, category });
                        try { await setCached(id, category); } catch (e) {}
                    }
                }
                // For any that weren't returned, fallback to General
                for (const e of batch) {
                    if (!classifiedEmails.find((c) => c.id === e.id)) {
                        classifiedEmails.push({ ...e, category: "General" });
                        try { await setCached(e.id, "General"); } catch (e) {}
                    }
                }
            } else {
                warnings.push(`Unable to parse classification response for batch starting at index ${i}. Defaulted all ${batch.length} messages to General.`);
                console.error("AI classification response could not be parsed as JSON array.", { respText });
                // fallback: mark all in batch as General and cache
                for (const e of batch) {
                    classifiedEmails.push({ ...e, category: "General" });
                    try { await setCached(e.id, "General"); } catch (er) {}
                }
            }

            // brief pause between batches
            await wait(300);
        }

        return NextResponse.json({ classifiedEmails, warnings, providersUsed: Array.from(providersUsed) });
    } catch (err) {
        console.error(err);
        return NextResponse.json({ error: err?.message || "Error during classification" }, { status: 500 });
    }
}
