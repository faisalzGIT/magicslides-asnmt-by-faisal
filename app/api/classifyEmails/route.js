import { NextResponse } from "next/server";
import { init, getCached, setCached } from "./cache";

export async function POST(req) {
    try {
        const { emails } = await req.json();

        const apiKey = process.env.GEMINI_API_KEY;

        if (!apiKey) {
            return NextResponse.json({ error: "Missing Gemini API key in environment" }, { status: 500 });
        }

        // Helper: wait
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));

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

        // Make requests sequentially with retries/backoff to avoid hitting rate limits
        const classifiedEmails = [];
        for (const email of emails) {
            // If already cached, return cached category
            const cached = getCached(email.id);
            if (cached) {
                classifiedEmails.push({ ...email, category: cached });
                continue;
            }
            const prompt = `
Classify this email into one of these: Important, Promotions, Social, Marketing, Spam, General.

Examples:
- "Meeting tomorrow at 9AM" → Important
- "50% OFF on shoes" → Promotions
- "You have a new Instagram follower" → Social
- "Our monthly product newsletter" → Marketing
- "Claim your free gift" → Spam

Email:
Subject: ${email.subject}
From: ${email.from}
Snippet: ${email.snippet}

Answer with only one word from the list.
`;

            let attempts = 0;
            let category = "General";
            while (attempts < 4) {
                attempts += 1;
                try {
                    const res = await fetch(
                        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent",
                        {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "x-goog-api-key": apiKey,
                            },
                            body: JSON.stringify({
                                contents: [{ parts: [{ text: prompt }] }],
                                generationConfig: {
                                    temperature: 0.3,
                                    maxOutputTokens: 20,
                                },
                            }),
                        }
                    );

                    // If we hit a rate limit or server error, handle it
                    if (!res.ok) {
                        const body = await res.text();
                        console.error(`Gemini API error (status=${res.status}):`, body);
                        // If 429 Too Many Requests, retry with exponential backoff
                        if (res.status === 429) {
                            const backoff = 200 * Math.pow(2, attempts - 1);
                            await wait(backoff);
                            continue;
                        }
                        // For other errors, don't retry many times
                        break;
                    }

                    const data = await res.json();

                    let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
                    raw = raw.split("\n")[0].trim();
                    const lowered = raw.toLowerCase();

                    // Try to match any allowed category name inside the response
                    let matched = null;
                    for (const c of allowedCategories) {
                        const lc = c.toLowerCase();
                        const re = new RegExp("\\b" + lc + "\\b", "i");
                        if (re.test(lowered)) {
                            matched = c;
                            break;
                        }
                    }

                    // Try synonyms
                    if (!matched) {
                        for (const [key, val] of Object.entries(synonyms)) {
                            if (lowered.includes(key)) {
                                matched = val;
                                break;
                            }
                        }
                    }

                    // Fallback: sanitize first token
                    if (!matched) {
                        let token = raw.replace(/[^a-zA-Z ]/g, "").split(" ")[0] || "General";
                        token = token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
                        if (allowedCategories.includes(token)) matched = token;
                    }

                    category = matched || "General";

                    break; // success
                } catch (err) {
                    console.error("Error calling Gemini API:", err);
                    const backoff = 200 * Math.pow(2, attempts - 1);
                    await wait(backoff);
                    continue;
                }
            }

            classifiedEmails.push({ ...email, category });

            // Save to cache (best-effort)
            try {
                await setCached(email.id, category);
            } catch (e) {
                // ignore cache set errors
            }

            // Small pause between requests to reduce burst rate
            await wait(150);
        }

        return NextResponse.json({ classifiedEmails });
    } catch (err) {
        console.error(err);
        return NextResponse.json({ error: "Error during classification" }, { status: 500 });
    }
}
